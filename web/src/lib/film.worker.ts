import { createSource, type ToSource } from './film-source';

const scope = self as unknown as { onmessage: (e: MessageEvent<ToSource>) => void; postMessage: (m: unknown, transfer: Transferable[]) => void };
const source = createSource((m, transfer) => scope.postMessage(m, transfer ?? []));
scope.onmessage = (e) => source(e.data);
