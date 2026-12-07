import type { BunnyDb, BunnyTx } from '../../../infra/db/bunny-store.js';
import { bunnyReadStates } from '../../../infra/db/schema/bunny-store.js';

/** Bunny initialization backs the read states up with the rest of its data and clears them. */
export function bunnyReadStateResetOwner(db: BunnyDb) {
  return {
    name: 'readStates',
    snapshot: () => db.select().from(bunnyReadStates).all(),
    clear: (tx: BunnyTx) => {
      tx.delete(bunnyReadStates).run();
    },
  };
}
