import type { BunnyDb, BunnyTx } from '../../../infra/db/bunny-store.js';
import { bunnyMessageReactions } from '../../../infra/db/schema/bunny-store.js';

/** Bunny initialization backs the reactions up with the rest of its data and clears them. */
export function bunnyMessageReactionResetOwner(db: BunnyDb) {
  return {
    name: 'messageReactions',
    snapshot: () => db.select().from(bunnyMessageReactions).all(),
    clear: (tx: BunnyTx) => {
      tx.delete(bunnyMessageReactions).run();
    },
  };
}
