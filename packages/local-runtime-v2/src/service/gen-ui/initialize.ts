import { GenUiWidgetStore } from './widget-store.js';

const stores = new Map<string, GenUiWidgetStore>();

/** 同一个数据目录只用一个实例，保证状态写入、发布意图和部署记录走同一条串行队列。 */
export function genUiWidgetStoreFor(dataDir: string): GenUiWidgetStore {
  let store = stores.get(dataDir);
  if (!store) {
    store = new GenUiWidgetStore({ dataDir });
    stores.set(dataDir, store);
  }
  return store;
}
