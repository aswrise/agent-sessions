import { runIndexBatch, type IndexBatchJob } from "./catalog.ts";

declare const self: Worker;
self.onmessage = (event: MessageEvent<IndexBatchJob>) => self.postMessage(runIndexBatch(event.data));
