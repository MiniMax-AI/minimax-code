/**
 * The record of which capabilities Bunny has introduced to the user: dispatching a task,
 * a task space, a task report. The rows live in the Bunny store's settings.
 */
export { markBunnyFirstUse, readPendingBunnyFirstUses } from '../../infra/db/bunny-store.js';
